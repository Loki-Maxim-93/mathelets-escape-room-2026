const { createAppServer } = require('../server');

const { requestHandler } = createAppServer({ serverless: true });

module.exports = (req, res) => requestHandler(req, res);
