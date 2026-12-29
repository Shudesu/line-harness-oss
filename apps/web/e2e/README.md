# Sidebar browser regression tests

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter web exec playwright install --with-deps chromium webkit
pnpm --filter web test:e2e
```

The suite starts a local Next.js server and intercepts API requests with three
synthetic accounts. No Worker, credentials, or external service is needed.

Issue #506 reproduction: at a viewport below 1024px, open the hamburger menu,
then the active account button. The account menu must receive pointer input
above the sidebar. The test checks hit testing with `elementFromPoint`, taps a
different account, verifies the saved selection, and checks Escape and outside
click dismissal. It covers 390px, 1023px, and the 1024px desktop breakpoint in
Chromium and WebKit; it does not replace testing on a physical iPhone.
