const { createHarness } = require('./harness.cjs');
const h = createHarness(8779);
(async () => {
  await h.start();
  const d = await h.device('shot', 'owner', { viewport: { width: 1280, height: 200 } });
  await h.open(d.page);
  console.log('tab title:', await d.page.title(), '| header:', await d.page.textContent('.brand__name'));
  await d.page.screenshot({ path: h.SHOTS + '/header-noctune.png', clip: { x: 0, y: 0, width: 640, height: 64 } });
  await d.ctx.close(); h.server.close();
})();
