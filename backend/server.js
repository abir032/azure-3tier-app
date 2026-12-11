require('dotenv').config({ quiet: true });                // local dev only; never overrides vars set by systemd
const express = require('express');
const mysql = require('mysql2/promise');
const os = require('os');

const app = express();
app.set('trust proxy', 1);                   // client IP from X-Forwarded-For (behind Nginx)
app.use(express.json());                     // parse JSON request bodies

// Connection pool: reuses DB connections instead of opening one per request
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionLimit: 10,
  connectTimeout: 5000,                      // fail fast if the DB host is unreachable
});

// Health check: used by load-balancer probes and monitoring. Cheap, no auth.
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', server: os.hostname() });
  } catch (err) {
    res.status(503).json({ status: 'error', db: err.message, server: os.hostname() });
  }
});

// List tasks
app.get('/api/tasks', async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM tasks ORDER BY id DESC');
  res.json(rows);
});

// Add a task
app.post('/api/tasks', async (req, res) => {
  const title = String(req.body?.title ?? '').trim();
  if (!title) return res.status(400).json({ error: 'title is required' });
  if (title.length > 255) return res.status(400).json({ error: 'title is too long' });
  const [result] = await pool.query('INSERT INTO tasks (title) VALUES (?)', [title]);
  res.status(201).json({ id: result.insertId, title, done: false });
});

// Toggle done / not done
app.patch('/api/tasks/:id', async (req, res) => {
  const [result] = await pool.query('UPDATE tasks SET done = NOT done WHERE id = ?', [req.params.id]);
  if (result.affectedRows === 0) return res.status(404).json({ error: 'task not found' });
  res.json({ ok: true });
});

// Delete a task
app.delete('/api/tasks/:id', async (req, res) => {
  const [result] = await pool.query('DELETE FROM tasks WHERE id = ?', [req.params.id]);
  if (result.affectedRows === 0) return res.status(404).json({ error: 'task not found' });
  res.json({ ok: true });
});

// Unknown /api routes
app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

// Final error handler: Express 5 forwards rejected async handlers here
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode;
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: err.expose ? err.message : 'bad request' });
  }
  res.status(500).json({ error: 'internal error' });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`API listening on 0.0.0.0:${PORT} (${process.env.NODE_ENV || 'development'})`);
});

// Graceful shutdown: systemd sends SIGTERM on stop/restart
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  const force = setTimeout(() => {
    console.error('Shutdown timed out, forcing exit');
    process.exit(1);
  }, 10000);
  force.unref();
  server.close(async () => {
    try {
      await pool.end();
      console.log('Shutdown complete');
      process.exit(0);
    } catch (err) {
      console.error('Error closing DB pool:', err);
      process.exit(1);
    }
  });
  server.closeIdleConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
