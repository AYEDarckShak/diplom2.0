const express = require('express');
const Database = require('better-sqlite3');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
const PORT = process.env.PORT || 3000;

// В реальном продакшене JWT_SECRET обязателен как переменная окружения.
// Значение по умолчанию оставлено только для локальной разработки/демонстрации.
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me-in-production';
const TOKEN_TTL = '8h';

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Отдача статических файлов из текущей директории
app.use(express.static(__dirname));

// Редирект с корневого пути на страницу логина
app.get('/', (req, res) => {
  res.redirect('/login.html');
});

// Путь к БД. На Vercel файловая система только для чтения (кроме /tmp),
// поэтому при холодном старте копируем закоммиченную БД в /tmp.
function resolveDbPath() {
  const bundled = path.join(__dirname, 'startup_manager.db');
  if (!process.env.VERCEL) return bundled;
  const tmpPath = '/tmp/startup_manager.db';
  if (!fs.existsSync(tmpPath) && fs.existsSync(bundled)) {
    fs.copyFileSync(bundled, tmpPath);
  }
  return tmpPath;
}

// Открываем или создаем БД SQLite
let db;
try {
  db = new Database(resolveDbPath());
  console.log('✓ Подключено к SQLite базе данных');
  initializeDatabase();
} catch (error) {
  console.error('❌ Ошибка подключения к БД:', error.message);
  process.exit(1);
}

// Инициализация БД
function initializeDatabase() {
  try {
    // Создание таблицы users
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        email TEXT,
        role TEXT DEFAULT 'participant',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Создание таблицы projects
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'active',
        manager_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        due_date DATE,
        FOREIGN KEY (manager_id) REFERENCES users(id)
      )
    `);

    // Создание таблицы tasks
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'new',
        priority TEXT DEFAULT 'medium',
        project_id INTEGER NOT NULL,
        assignee_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        due_date DATE,
        FOREIGN KEY (project_id) REFERENCES projects(id),
        FOREIGN KEY (assignee_id) REFERENCES users(id)
      )
    `);

    // Создание таблицы team_members
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT,
        role TEXT DEFAULT 'participant',
        join_date DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Вставка тестовых данных (пароли хранятся в виде bcrypt-хэша)
    const existingAdmin = db.prepare('SELECT id FROM users WHERE username = ?').get('admin');
    if (!existingAdmin) {
      const insertUser = db.prepare(`
        INSERT INTO users (id, username, password, email, role)
        VALUES (?, ?, ?, ?, ?)
      `);
      insertUser.run(1, 'admin', bcrypt.hashSync('1234', 10), 'admin@example.com', 'manager');
      insertUser.run(2, 'user', bcrypt.hashSync('1234', 10), 'user@example.com', 'participant');
    }

    console.log('✓ База данных инициализирована');
  } catch (error) {
    console.error('❌ Ошибка инициализации БД:', error.message);
  }
}

// === АВТОРИЗАЦИЯ / MIDDLEWARE ===

// Проверка JWT-токена. Требуется для всех защищенных эндпоинтов.
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ success: false, message: 'Требуется авторизация' });
  }

  jwt.verify(token, JWT_SECRET, (err, payload) => {
    if (err) {
      return res.status(401).json({ success: false, message: 'Недействительный или истекший токен' });
    }
    req.user = payload; // { id, username, role }
    next();
  });
}

// Проверка роли "manager". Использовать ПОСЛЕ authenticateToken.
function requireManager(req, res, next) {
  if (!req.user || req.user.role !== 'manager') {
    return res.status(403).json({ success: false, message: 'Недостаточно прав. Требуется роль менеджера' });
  }
  next();
}

function sanitizeUser(user) {
  if (!user) return user;
  const { password, ...safeUser } = user;
  return safeUser;
}

// === REST API endpoints ===

// Регистрация
app.post('/api/register', (req, res) => {
  try {
    const { username, email, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Логин и пароль обязательны' });
    }
    if (password.length < 4) {
      return res.status(400).json({ success: false, message: 'Пароль должен содержать минимум 4 символа' });
    }

    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) {
      return res.status(409).json({ success: false, message: 'Пользователь с таким логином уже существует' });
    }

    // Роль новых пользователей всегда 'participant' — назначение роли 'manager'
    // самим пользователем при регистрации было бы уязвимостью повышения привилегий.
    const passwordHash = bcrypt.hashSync(password, 10);
    const stmt = db.prepare(
      'INSERT INTO users (username, password, email, role) VALUES (?, ?, ?, ?)'
    );
    const result = stmt.run(username, passwordHash, email || null, 'participant');

    res.status(201).json({ success: true, id: result.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Ошибка регистрации: ' + error.message });
  }
});

// Вход
app.post('/api/login', (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Введите логин и пароль' });
    }

    const stmt = db.prepare('SELECT * FROM users WHERE username = ?');
    const user = stmt.get(username);

    // Роль, присланная с формы входа, НЕ используется для проверки — реальная
    // роль всегда берется из базы данных, чтобы клиент не мог её подделать.
    if (!user || !bcrypt.compareSync(password, user.password)) {
      return res.status(401).json({ success: false, message: 'Неверные учетные данные' });
    }

    const safeUser = sanitizeUser(user);
    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: TOKEN_TTL }
    );

    res.json({ success: true, user: safeUser, token });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Ошибка БД: ' + error.message });
  }
});

// Публичная (без авторизации) сводная статистика — используется на лендинге/странице входа.
// Отдает только агрегированные числа, без каких-либо чувствительных данных.
app.get('/api/public/stats', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT 
        (SELECT COUNT(*) FROM projects) as total_projects,
        (SELECT COUNT(*) FROM projects WHERE status = 'active') as active_projects,
        (SELECT COUNT(*) FROM tasks WHERE status = 'completed') as completed_tasks,
        (SELECT COUNT(*) FROM team_members) as team_members
    `);
    const stats = stmt.get();
    res.json(stats || {});
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Все эндпоинты ниже требуют авторизации
app.use('/api', authenticateToken);

// Получить все проекты
app.get('/api/projects', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT p.*, u.username as manager_name 
      FROM projects p 
      LEFT JOIN users u ON p.manager_id = u.id
      ORDER BY p.created_at DESC
    `);
    const projects = stmt.all();
    res.json(projects);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Получить один проект
app.get('/api/projects/:id', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT p.*, u.username as manager_name 
      FROM projects p 
      LEFT JOIN users u ON p.manager_id = u.id
      WHERE p.id = ?
    `);
    const project = stmt.get(req.params.id);
    if (!project) {
      return res.status(404).json({ success: false, message: 'Проект не найден' });
    }
    res.json(project);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Создать проект (только менеджер)
app.post('/api/projects', requireManager, (req, res) => {
  try {
    const { name, description, due_date } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Название проекта обязательно' });
    }

    const stmt = db.prepare(
      'INSERT INTO projects (name, description, manager_id, due_date) VALUES (?, ?, ?, ?)'
    );
    // manager_id всегда берется из проверенного токена, а не из тела запроса
    const result = stmt.run(name.trim(), description || null, req.user.id, due_date || null);

    res.status(201).json({ success: true, id: result.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Обновить проект (только менеджер)
app.put('/api/projects/:id', requireManager, (req, res) => {
  try {
    const { name, description, status, due_date } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Название проекта обязательно' });
    }

    const stmt = db.prepare(
      'UPDATE projects SET name = ?, description = ?, status = ?, due_date = ? WHERE id = ?'
    );
    const result = stmt.run(name.trim(), description || null, status, due_date || null, req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Проект не найден' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Удалить проект (только менеджер)
app.delete('/api/projects/:id', requireManager, (req, res) => {
  try {
    const stmt = db.prepare('DELETE FROM projects WHERE id = ?');
    const result = stmt.run(req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Проект не найден' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Получить все задачи
app.get('/api/tasks', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT t.*, u.username as assignee_name, p.name as project_name
      FROM tasks t
      LEFT JOIN users u ON t.assignee_id = u.id
      LEFT JOIN projects p ON t.project_id = p.id
      ORDER BY t.created_at DESC
    `);
    const tasks = stmt.all();
    res.json(tasks);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Получить задачи проекта
app.get('/api/projects/:id/tasks', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT t.*, u.username as assignee_name
      FROM tasks t
      LEFT JOIN users u ON t.assignee_id = u.id
      WHERE t.project_id = ?
      ORDER BY t.created_at DESC
    `);
    const tasks = stmt.all(req.params.id);
    res.json(tasks);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Создать задачу (только менеджер)
app.post('/api/tasks', requireManager, (req, res) => {
  try {
    const { title, description, priority, project_id, assignee_id, due_date } = req.body;

    if (!title || !title.trim() || !project_id) {
      return res.status(400).json({ success: false, message: 'Название задачи и проект обязательны' });
    }

    const stmt = db.prepare(
      'INSERT INTO tasks (title, description, priority, project_id, assignee_id, due_date) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const result = stmt.run(
      title.trim(),
      description || null,
      priority || 'medium',
      project_id,
      assignee_id || null,
      due_date || null
    );

    res.status(201).json({ success: true, id: result.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Обновить задачу (менеджер и участник — например, смена статуса своей задачи)
app.put('/api/tasks/:id', (req, res) => {
  try {
    const { title, description, status, priority, assignee_id, due_date } = req.body;

    const stmt = db.prepare(
      'UPDATE tasks SET title = ?, description = ?, status = ?, priority = ?, assignee_id = ?, due_date = ? WHERE id = ?'
    );
    const result = stmt.run(title, description, status, priority, assignee_id, due_date, req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Задача не найдена' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Удалить задачу (только менеджер)
app.delete('/api/tasks/:id', requireManager, (req, res) => {
  try {
    const stmt = db.prepare('DELETE FROM tasks WHERE id = ?');
    const result = stmt.run(req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Задача не найдена' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Получить команду
app.get('/api/team', (req, res) => {
  try {
    const stmt = db.prepare('SELECT * FROM team_members ORDER BY join_date DESC');
    const team = stmt.all();
    res.json(team);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Добавить члена команды (только менеджер)
app.post('/api/team', requireManager, (req, res) => {
  try {
    const { name, email, role } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Имя обязательно' });
    }

    const stmt = db.prepare(
      'INSERT INTO team_members (name, email, role) VALUES (?, ?, ?)'
    );
    const result = stmt.run(name.trim(), email || null, role || 'participant');

    res.status(201).json({ success: true, id: result.lastInsertRowid });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Удалить члена команды (только менеджер)
app.delete('/api/team/:id', requireManager, (req, res) => {
  try {
    const stmt = db.prepare('DELETE FROM team_members WHERE id = ?');
    const result = stmt.run(req.params.id);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'Участник не найден' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Получить статистику
app.get('/api/stats', (req, res) => {
  try {
    const stmt = db.prepare(`
      SELECT 
        (SELECT COUNT(*) FROM projects) as total_projects,
        (SELECT COUNT(*) FROM projects WHERE status = 'active') as active_projects,
        (SELECT COUNT(*) FROM tasks) as total_tasks,
        (SELECT COUNT(*) FROM tasks WHERE status = 'completed') as completed_tasks,
        (SELECT COUNT(*) FROM tasks WHERE status = 'in_progress') as in_progress_tasks,
        (SELECT COUNT(*) FROM team_members) as team_members
    `);
    const stats = stmt.get();
    res.json(stats || {});
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 404 для остальных /api/* маршрутов
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: 'Маршрут не найден' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`✓ Сервер запущен на http://localhost:${PORT}`);
    console.log(`✓ Откройте браузер: http://localhost:${PORT}`);
  });
}

module.exports = app;

// Закрытие БД при выходе
process.on('exit', () => {
  db.close();
});
