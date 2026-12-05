// Challenge detection.
//
// Weave does not pretend it can solve an anti-bot challenge. P0.1-era testing
// established that fingerprint patches do not clear Cloudflare: the clearance
// cookie comes from Cloudflare's risk engine after a real browser passes. What
// the product can do is (a) recognise that a challenge is in the way, and
// (b) hand control to the user, whose completed challenge lands in the same
// persistent partition the agent uses.
//
// So this module's job is honesty: say "needs a human" instead of returning a
// page whose content is a challenge interstitial and letting the agent parse it
// as if it were data.

const CHALLENGE_SCRIPT = `
(() => {
  const title = document.title || '';
  const html = document.documentElement ? document.documentElement.outerHTML : '';

  // Cloudflare interstitials: the managed challenge and the "checking" page.
  const cfTitle = /just a moment|attention required|checking your browser|请稍候|验证/i.test(title);
  const cfBody =
    /cf-browser-verification|cf_chl_opt|challenge-platform|__cf_chl_|cf-turnstile/i.test(html);
  const cfForm = Boolean(document.querySelector('#challenge-form, #cf-challenge-running'));

  // Generic markers for other vendors and login walls.
  const turnstile = /turnstile/i.test(html);
  const recaptcha = /g-recaptcha|recaptcha\\/api/i.test(html);
  const hcaptcha = /h-captcha|hcaptcha\\.com/i.test(html);
  const loginWall = Boolean(
    document.querySelector('input[type="password"]')
  );

  const isChallenge = cfTitle || cfBody || cfForm || turnstile || recaptcha || hcaptcha;

  return {
    challenge: isChallenge,
    kind: cfBody || cfTitle || cfForm ? 'cloudflare' : turnstile ? 'turnstile' : recaptcha ? 'recaptcha' : hcaptcha ? 'hcaptcha' : 'none',
    title,
    hasPasswordField: loginWall,
    // A short hint the UI can show without re-reading the page.
    hint: isChallenge
      ? '页面需要人工完成验证，完成后同一窗格即可继续'
      : loginWall
        ? '页面包含登录表单，可能需要人工登录'
        : '',
  };
})()
`

/**
 * Inspect the current page for an anti-bot challenge.
 *
 * @param {{ evaluate: Function }} driver
 * @param {string} paneId
 */
async function detect(driver, paneId) {
  const result = await driver.evaluate(paneId, CHALLENGE_SCRIPT)
  if (!result.ok) return result
  return { ok: true, ...(result.value ?? {}) }
}

module.exports = { detect, CHALLENGE_SCRIPT }
