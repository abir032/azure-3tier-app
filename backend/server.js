require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const os = require('os');

const app = express();
app.use(express.json());                     // parse JSON request bodies

// Connection pool: reuses DB connections instead of opening one per request
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionLimit: 10,
});

// Health check: used later by the load balancer and monitoring
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', server: os.hostname() });
  } catch (err) {
    res.status(500).json({ status: 'error', db: err.message, server: os.hostname() });
  }
});

// List tasks
app.get('/api/tasks', async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM tasks ORDER BY id DESC');
  res.json(rows);
});

// Add a task
app.post('/api/tasks', async (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'title is required' });
  const [result] = await pool.query('INSERT INTO tasks (title) VALUES (?)', [title]);
  res.status(201).json({ id: result.insertId, title, done: false });
});

// Toggle done / not done
app.patch('/api/tasks/:id', async (req, res) => {
  await pool.query('UPDATE tasks SET done = NOT done WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

// Delete a task
app.delete('/api/tasks/:id', async (req, res) => {
  await pool.query('DELETE FROM tasks WHERE id = ?', [req.params.id]);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`API listening on port ${PORT}`));