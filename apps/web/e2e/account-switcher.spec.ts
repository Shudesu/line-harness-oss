import { expect, test } from '@playwright/test'

// Synthetic accounts only; every API request is intercepted before it leaves the browser.
const accounts = ['Alpha', 'Beta', 'Gamma'].map((name, index) => ({
  id: `test-account-${index}`,
  channelId: `test-channel-${index}`,
  name,
  isActive: true,
  country: null,
  role: null,
  displayOrder: index,
}))

for (const width of [390, 1023, 1024]) {
  test.describe(`account switcher at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 1024 })

    test('account options receive pointer input above the sidebar', async ({ page }) => {
      await page.route('**/*', async route => {
        const url = new URL(route.request().url())
        if (url.origin !== 'http://127.0.0.1:3101') return route.abort()
        if (url.pathname === '/api/auth/session') {
          return route.fulfill({ json: { success: true, data: { role: 'owner' } } })
        }
        if (url.pathname === '/api/line-accounts') {
          return route.fulfill({ json: { success: true, data: accounts } })
        }
        if (url.pathname === '/api/inbox/unanswered/count') {
          return route.fulfill({ json: { success: true, data: { total: 0 } } })
        }
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/')) {
          return route.fulfill({ status: 503, json: { success: false } })
        }
        return route.continue()
      })

      await page.goto('/news')
      if (width < 1024) await page.getByRole('button', { name: 'メニュー', exact: true }).tap()
      const sidebar = page.locator('aside:visible')
      await sidebar.getByRole('button', { name: /Alpha/ }).click()
      const menu = page.getByRole('menu')
      await expect(menu.getByRole('menuitem')).toHaveCount(3)
      const option = menu.getByRole('menuitem', { name: /Beta/ })
      await expect(option).toBeVisible()

      // Visibility alone passes when the menu is painted behind the drawer.
      await expect.poll(() => option.evaluate(element => {
        const rect = element.getBoundingClientRect()
        return element.contains(document.elementFromPoint(
          rect.x + rect.width / 2, rect.y + rect.height / 2,
        ))
      })).toBe(true)
      if (width < 1024) await option.tap()
      else await option.click()
      await expect(menu).toBeHidden()
      await expect(sidebar.getByRole('button', { name: /Beta/ })).toBeVisible()
      await expect.poll(() => page.evaluate(() => localStorage.getItem('lh_selected_account')))
        .toBe(accounts[1].id)

      // Dismissal and focus restoration must still work above the sidebar.
      const trigger = sidebar.getByRole('button', { name: /Beta/ })
      await trigger.click()
      await expect(menu).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
      await expect(trigger).toBeFocused()
      await trigger.click()
      await expect(menu).toBeVisible()
      await page.mouse.click(width - 10, 600)
      await expect(menu).toBeHidden()
    })
  })
}
