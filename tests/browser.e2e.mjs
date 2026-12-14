import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { fixture, eventually } from './fixture.mjs';

test(
  'owner uses desktop and mobile UI with a real loopback OAuth callback and WebSocket fanout',
  { timeout: 60000 },
  async (t) => {
    const h = await fixture(t, { autoReply: true });
    const edge =
      process.env.RELAY_BROWSER ||
      (process.platform === 'win32'
        ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
        : '');
    const browser = await chromium.launch({
      headless: true,
      ...(edge && existsSync(edge) ? { executablePath: edge } : {}),
    });
    t.after(() => browser.close());
    await mkdir('test-results', { recursive: true });
    const context = await browser.newContext({
      viewport: { width: 1360, height: 820 },
      locale: 'ja-JP',
    });
    const page = await context.newPage();
    const errors = [];
    context.on('weberror', (e) => errors.push(e.error().message));
    context.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('401')) errors.push(m.text());
    });
    page.setDefaultTimeout(6000);
    t.after(async () => {
      if (errors.length)
        console.log(
          'UI errors:',
          errors.map((s) => s.slice(0, 120)),
        );
      if (!page.isClosed()) await page.screenshot({ path: 'test-results/final.png' }).catch(() => {});
    });
    const by = (label, p = page) => p.getByRole('button', { name: label, exact: true });
    const text = (s, p = page) => p.getByText(s, { exact: true }).first().waitFor();
    const click = (s, p = page) => by(s, p).click();
    const snap = (name, p = page) => p.screenshot({ path: 'test-results/' + name + '.png' });
    const noOverflow = async (p) =>
      assert.equal(
        await p.evaluate(
          () =>
            document.body.scrollWidth <= innerWidth &&
            document.querySelector('main').getBoundingClientRect().right <= innerWidth + 1,
        ),
        true,
      );
    try {
      // The first artifact is a self-contained, offline map of all seven views.
      const preview = await context.newPage();
      await preview.goto(new URL('../docs/ui-preview.html', import.meta.url).href);
      for (const size of [
        { width: 1360, height: 820 },
        { width: 390, height: 844 },
      ]) {
        await preview.setViewportSize(size);
        for (const id of ['login', 'dm', 'create', 'group', 'trace', 'agents', 'consent']) {
          await preview.locator('header a[href="#' + id + '"]').click();
          await preview.locator('#' + id + ' h1').waitFor();
          assert.equal(await preview.locator('article section:visible').count(), 1);
          assert.equal(
            await preview.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
        }
      }
      await preview.close();
      await page.goto(h.origin);
      await page.getByLabel('アクセスキー').fill(h.owner);
      await click('ログイン');
      await text('同期中');
      await snap('direct');
      await click('接続と権限');
      await page.getByRole('link', { name: '模擬接続' }).first().click();
      await text('接続の確認');
      await snap('consent');
      await click('許可する');
      await page.getByText(/@dot · 購読中/).waitFor();
      await page.getByRole('link', { name: '模擬接続' }).click();
      await click('許可する');
      await page.getByText(/@dot-2 · 購読中/).waitFor();
      await snap('connections');
      await click('閉じる');
      const msg = page.getByLabel('メッセージ', { exact: true });
      await msg.fill('検索画面で必要な状態を整理してください。');
      await msg.press('Control+Enter');
      await text('@dot　返信あり');
      await click('グループを作成');
      await page.getByLabel('グループ名').fill('設計相談');
      await page.getByRole('checkbox').first().check();
      await page.getByRole('checkbox').nth(1).check();
      await click('作成');
      await text('# 設計相談');
      await msg.fill('まずは検索結果が 0 件の画面を確認します。');
      await click('送信');
      await text('通知なし');
      assert.equal(h.mock.requests.length, 1);
      const mobile = await context.newPage();
      mobile.setDefaultTimeout(6000);
      await mobile.setViewportSize({ width: 390, height: 844 });
      await mobile.goto(h.origin);
      await text('同期中', mobile);
      await click('@dot');
      assert.equal(await msg.inputValue(), '@dot ');
      await msg.fill('@dot 条件の変更と再検索ができるようにしたいです。');
      await click('送信');
      await text('@dot　返信あり');
      await text('@dot　返信あり', mobile);
      await snap('group');
      await snap('mobile', mobile);
      await noOverflow(page);
      await noOverflow(mobile);
      assert.equal(h.mock.requests.length, 2);
      assert.ok(h.mock.requests.every((x) => x.bot === 'dot'));
      await page
        .getByRole('button', { name: /返信あり/ })
        .first()
        .click();
      await text('配信の詳細');
      await snap('trace');
      await click('閉じる');
      await click('会話リスト', mobile);
      await click('Dot', mobile);
      await text('検索画面で必要な状態を整理してください。', mobile);
      // Losing a tab update cannot lose the durable conversation. Turn the
      // second tab back into a fresh reader after a second synthetic post.
      await mobile.reload();
      await text('@dot　返信あり', mobile);
      await noOverflow(mobile);
      await msg.fill('@unknown 宛先にいない Bot');
      assert.equal(await by('送信').isDisabled(), true);
      await msg.fill('<img src=x onerror=alert(1)>');
      await click('送信');
      await text('<img src=x onerror=alert(1)>');
      assert.equal(await page.locator('.message img').count(), 0);
      await page.reload();
      await text('設計相談');
      await text('通知なし');
      await click('接続と権限');
      await by('許可を取り消す').first().click();
      await click('取り消す');
      await page.getByText(/@dot は未接続/).waitFor();
      await click('ログアウト');
      await text('会話を開く');
      await text('会話を開く', mobile);
      assert.equal(await page.locator('.message').count(), 0);
      assert.deepEqual(h.mock.errors, []);
      assert.deepEqual(errors, []);
      await eventually(() => h.mock.executions.size === 2);
    } catch (e) {
      await snap('failed');
      console.log(
        'UI errors:',
        errors.map((s) => s.slice(0, 110)),
      );
      console.log('UI state:', (await page.locator('body').innerText()).slice(-550));
      throw e;
    }
  },
);
