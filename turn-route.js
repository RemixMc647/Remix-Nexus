// GET /api/turn-credentials -> array of ICE servers (temporary Metered credentials).
// Needs two env vars on Render:  METERED_DOMAIN (e.g. remix-nexus.metered.live)  and  METERED_API_KEY
module.exports = function mountTurnRoute(app) {
  app.get('/api/turn-credentials', async (req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || auth.length < 20) {
      return res.status(401).json({ error: 'login required' });
    }
    const domain = process.env.METERED_DOMAIN;
    const key = process.env.METERED_API_KEY;
    if (!domain || !key) return res.status(503).json({ error: 'TURN not configured' });
    try {
      const r = await fetch('https://' + domain + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(key));
      if (!r.ok) return res.status(502).json({ error: 'TURN provider error' });
      res.set('Cache-Control', 'no-store');
      res.json(await r.json());
    } catch (e) {
      res.status(502).json({ error: 'TURN provider unreachable' });
    }
  });
};
