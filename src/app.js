const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const dotenv = require('dotenv');
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../.env.local'), override: true });
const openApiSpec = require('../contracts/openapi.json');

let clerkMiddleware = null;
try { ({ clerkMiddleware } = require('@clerk/express')); } catch (_) { clerkMiddleware = null; }

const app = express();
app.use(bodyParser.json({ limit: '2mb' }));
app.use(bodyParser.urlencoded({ extended: true }));

app.use((req, res, next) => {
  const allowedOrigin = process.env.CORS_ORIGIN || 'http://localhost:5173';
  const origin = req.headers.origin;
  if (!origin || origin === allowedOrigin) res.setHeader('Access-Control-Allow-Origin', origin || allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-user-id,x-family-id,x-request-id');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const hasClerkKeys = !!(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY);
if (typeof clerkMiddleware === 'function' && hasClerkKeys) {
  app.use(clerkMiddleware());
}

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'medical-hub-document-service', timestamp: new Date().toISOString() }));
app.get('/openapi.json', (req, res) => res.json(openApiSpec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, { explorer: true }));

app.use('/internal/v1/documents', require('./routes/internalAiRoutes'));
app.use('/v1/documents', require('./routes/documentRoutes'));

app.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Not found' } }));
app.use((err, req, res, next) => { // eslint-disable-line
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: { code: 'validation_error', message: 'File too large' } });
  const status = err.status || 500;
  console.error('doc-service error', err && err.message ? err.message : err);
  res.status(status).json({ error: { code: err.code || 'internal_error', message: status === 500 ? 'Internal server error' : err.message } });
});

module.exports = app;
