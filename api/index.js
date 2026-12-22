const { createAppServer } = require('../server');

let cachedHandler = null;

module.exports = (req, res) => {
  try {
    if (!cachedHandler) {
      cachedHandler = createAppServer({ serverless: true }).requestHandler;
    }
    return cachedHandler(req, res);
  } catch (err) {
    console.error('Serverless init/handler error:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Server initialization error' }));
  }
};
