export async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch (error) {
    throw new Error(
      'Playwright is not installed. Run `npm install` and then `npx playwright install chromium` before using redeem automation.',
      { cause: error },
    );
  }
}
