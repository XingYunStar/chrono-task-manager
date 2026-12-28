import fs from 'node:fs';
import path from 'node:path';

const MAX_RUNS = 500;

function writeJsonAtomic(filePath, value) {
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

function loadJson(filePath, label) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = filePath.replace(/\.json$/, `.corrupt-${stamp}.json`);
    try {
      fs.renameSync(filePath, backupPath);
      console.error(`[store] ${label} 文件无法解析，已备份到 ${backupPath}: ${error.message}`);
    } catch (backupError) {
      console.error(`[store] ${label} 文件无法解析且备份失败: ${backupError.message}`);
    }
    return null;
  }
}

/**
 * JSON-backed persistence with atomic file replacement.
 */
export class Store {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.tasksFile = path.join(dataDir, 'tasks.json');
    this.runsFile = path.join(dataDir, 'runs.json');
    fs.mkdirSync(dataDir, { recursive: true });

    const tasks = loadJson(this.tasksFile, '任务');
    const runs = loadJson(this.runsFile, '运行记录');
    this.tasks = Array.isArray(tasks) ? tasks : [];
    this.runs = Array.isArray(runs) ? runs : [];

    if (this.runs.length > MAX_RUNS) {
      this.runs = this.runs.slice(0, MAX_RUNS);
    }
  }

  persistTasks() {
    writeJsonAtomic(this.tasksFile, this.tasks);
  }

  persistRuns() {
    writeJsonAtomic(this.runsFile, this.runs);
  }

  listTasks() {
    return this.tasks;
  }

  getTask(id) {
    return this.tasks.find((task) => task.id === id);
  }

  addTask(task) {
    this.tasks.unshift(task);
    this.persistTasks();
    return task;
  }

  updateTask(id, patch) {
    const task = this.getTask(id);
    if (!task) return null;
    Object.assign(task, patch);
    this.persistTasks();
    return task;
  }

  deleteTask(id) {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index === -1) return false;
    this.tasks.splice(index, 1);
    this.persistTasks();
    return true;
  }

  addRun(run) {
    this.runs.unshift(run);
    if (this.runs.length > MAX_RUNS) this.runs.length = MAX_RUNS;
    this.persistRuns();
    return run;
  }

  getRun(id) {
    return this.runs.find((run) => run.id === id) || null;
  }

  listRuns({ limit = 100, taskId = null } = {}) {
    const source = taskId
      ? this.runs.filter((run) => run.taskId === taskId)
      : this.runs;
    return source.slice(0, Math.max(0, Math.min(limit, MAX_RUNS)));
  }
}
