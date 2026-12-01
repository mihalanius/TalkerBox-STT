/**
 * Talker Voice — host-часть плагина DSH.
 *
 * Держит локальный сервис распознавания (server/asr_service.py) живым, пока
 * плагин загружен: поднимает процесс при активации и гасит при выгрузке.
 * Модель и окружение — собственные, внутри папки плагина, от Talker Box не зависят.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOG_PREFIX = '[talker-voice]'

function resolvePaths(config) {
  const python = config.pythonPath || join(HERE, 'venv', 'Scripts', 'python.exe')
  const script = join(HERE, 'server', 'asr_service.py')
  const modelDir = config.modelDir || join(HERE, 'models', 'GigaAM-v4-onnx')
  return { python, script, modelDir }
}

async function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
      if (response.ok) {
        const body = await response.json()
        return body
      }
    } catch {
      // сервис ещё стартует
    }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return null
}

function startService(config) {
  const { python, script, modelDir } = resolvePaths(config)
  if (!existsSync(python)) {
    console.log(`${LOG_PREFIX} python не найден: ${python}`)
    return null
  }
  if (!existsSync(script)) {
    console.log(`${LOG_PREFIX} сервис не найден: ${script}`)
    return null
  }
  const args = [script, '--port', String(config.port ?? 8770), '--model-dir', modelDir,
    '--threads', String(config.threads ?? 4), '--context-ms', String(config.contextMs ?? 320)]
  // Микрофон выбирается в интерфейсе (имя пишется в mic.json). Числовой индекс не передаём:
  // индексы меняются между запусками и подставляют чужое устройство.
  const micSetting = String(config.mic ?? '').trim()
  if (micSetting && !/^\d+$/.test(micSetting)) {
    args.push('--mic', micSetting)
  }
  const child = spawn(python, args, {
    cwd: HERE,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', chunk => process.stdout.write(`${LOG_PREFIX} ${chunk}`))
  child.stderr?.on('data', chunk => process.stderr.write(`${LOG_PREFIX} ${chunk}`))
  child.on('exit', code => console.log(`${LOG_PREFIX} сервис завершился (code=${code})`))
  return child
}

export function apply(ctx, config = {}) {
  const port = Number(config.port ?? 8770)
  console.log(`${LOG_PREFIX} запуск сервиса на порту ${port}`)

  ctx.effect(() => {
    const child = startService({ ...config, port })
    let disposed = false
    waitHealthy(port, 25000).then(info => {
      if (disposed) return
      if (info) console.log(`${LOG_PREFIX} сервис готов: ${JSON.stringify(info)}`)
      else console.log(`${LOG_PREFIX} сервис не ответил на /health`)
    })
    return () => {
      disposed = true
      if (child && child.exitCode === null) {
        child.kill()
        console.log(`${LOG_PREFIX} сервис остановлен`)
      }
    }
  })
}
