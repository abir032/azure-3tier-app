import { useEffect, useState } from 'react';
import './App.css';

// Fetch wrapper: throws a readable error for network failures and non-2xx replies
async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error('Cannot reach API');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `API returned ${res.status}`);
  }
  return res.json();
}

// Health: a 503 still carries a JSON body worth showing
async function fetchHealth() {
  try {
    const res = await fetch('/api/health');
    return await res.json();
  } catch {
    return null;
  }
}

export default function App() {
  const [tasks, setTasks] = useState([]);
  const [title, setTitle] = useState('');
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');

  async function loadTasks() {
    try {
      setTasks(await api('/api/tasks'));
      setError('');
    } catch (err) {
      setError(`Cannot load tasks: ${err.message}`);
    }
  }

  useEffect(() => {
    let active = true;
    api('/api/tasks')
      .then((data) => active && (setTasks(data), setError('')))
      .catch((err) => active && setError(`Cannot load tasks: ${err.message}`));
    fetchHealth().then((h) => active && setHealth(h));
    return () => {
      active = false;
    };
  }, []);

  async function run(action) {
    try {
      await action();
      await loadTasks();
    } catch (err) {
      setError(err.message);
    }
  }

  async function addTask(e) {
    e.preventDefault();
    if (!title.trim()) return;
    await run(async () => {
      await api('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      setTitle('');
    });
  }

  function toggleTask(id) {
    return run(() => api(`/api/tasks/${id}`, { method: 'PATCH' }));
  }

  function deleteTask(id) {
    return run(() => api(`/api/tasks/${id}`, { method: 'DELETE' }));
  }

  return (
    <main className="app">
      <h1>Task Tracker</h1>
      <p className="status">
        {health
          ? `API: ${health.status} · DB: ${health.db} · served by ${health.server}`
          : 'API: unreachable'}
      </p>

      <form onSubmit={addTask}>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What needs doing?"
        />
        <button type="submit">Add</button>
      </form>

      {error && <p className="error">{error}</p>}

      <ul>
        {tasks.map((t) => (
          <li key={t.id} className={t.done ? 'done' : ''}>
            <span onClick={() => toggleTask(t.id)}>{t.title}</span>
            <button onClick={() => deleteTask(t.id)}>✕</button>
          </li>
        ))}
      </ul>
    </main>
  );
}