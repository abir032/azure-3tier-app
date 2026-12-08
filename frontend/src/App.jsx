import { useEffect, useState } from 'react';
import './App.css';

export default function App() {
  const [tasks, setTasks] = useState([]);
  const [title, setTitle] = useState('');
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');

  async function loadTasks() {
    try {
      const res = await fetch('/api/tasks');
      if (!res.ok) throw new Error(`API returned ${res.status}`);
      setTasks(await res.json());
      setError('');
    } catch (err) {
      setError(`Cannot reach API: ${err.message}`);
    }
  }

  useEffect(() => {
    loadTasks();
    fetch('/api/health')
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth(null));
  }, []);

  async function addTask(e) {
    e.preventDefault();
    if (!title.trim()) return;
    await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    setTitle('');
    loadTasks();
  }

  async function toggleTask(id) {
    await fetch(`/api/tasks/${id}`, { method: 'PATCH' });
    loadTasks();
  }

  async function deleteTask(id) {
    await fetch(`/api/tasks/${id}`, { method: 'DELETE' });
    loadTasks();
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