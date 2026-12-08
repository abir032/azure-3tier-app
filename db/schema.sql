-- 1. Database for the app
CREATE DATABASE IF NOT EXISTS taskdb;

-- 2. App user: can only log in from this machine, for now
CREATE USER IF NOT EXISTS 'taskuser'@'localhost' IDENTIFIED BY 'Lab#Pass2026';

-- 3. Least privilege: this user can touch only taskdb, not other databases
GRANT SELECT, INSERT, UPDATE, DELETE ON taskdb.* TO 'taskuser'@'localhost';
FLUSH PRIVILEGES;

-- 4. The table
USE taskdb;
CREATE TABLE IF NOT EXISTS tasks (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  title      VARCHAR(255) NOT NULL,
  done       BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
);
