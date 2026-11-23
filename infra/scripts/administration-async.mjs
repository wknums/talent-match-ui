import { execFile } from 'node:child_process'

export async function withAdministrationDeadline(operation, work, {
  timeoutMs = 180_000, code = 'administration_operation_timeout', cancel,
} = {}) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`The ${operation} operation did not complete within ${timeoutMs / 1000} seconds.`),
        { code, operatorMessage: `Timed out waiting for ${operation}. Preserve the journal and reconcile the recorded operation before retrying.`,
          timedOutOperation: operation })
      reject(error)
      try { cancel?.() }
      catch (cancelError) { error.cancellationCode = cancelError?.code ?? 'operation_cancel_failed' }
    }, timeoutMs)
  })
  try { return await Promise.race([Promise.resolve().then(work), timeout]) }
  finally { clearTimeout(timer) }
}

export function queryAdministrationSql(pool, text, values = {}, operation = 'administration SQL query', timeoutMs = 180_000) {
  const request = pool.request()
  for (const [key, value] of Object.entries(values)) request.input(key, value)
  return withAdministrationDeadline(operation, () => request.query(text),
    { timeoutMs, code: 'sql_operation_timeout', cancel: () => request.cancel?.() })
}

export function closeAdministrationPool(pool) {
  return withAdministrationDeadline('SQL connection cleanup', () => pool.close(),
    { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
}

export async function stopAdministrationCommand(child) {
  if (!Number.isInteger(child.pid) || child.pid < 1) throw new Error('No valid child PID is available for command cleanup.')
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
    return
  }
  const script = `$ErrorActionPreference='Stop'; $root=${child.pid};
$processes=@(Get-CimInstance Win32_Process);
$targets=[Collections.Generic.List[int]]::new(); $targets.Add($root);
for($index=0;$index -lt $targets.Count;$index++) {
  foreach($process in $processes) {
    if($process.ParentProcessId -eq $targets[$index] -and -not $targets.Contains([int]$process.ProcessId)) {
      $targets.Add([int]$process.ProcessId)
    }
  }
}
for($index=$targets.Count-1;$index -ge 0;$index--) {
  $target=$targets[$index];
  if(Get-Process -Id $target -ErrorAction Ignore) { Stop-Process -Id $target -Force }
}`
  await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000 },
      error => error ? reject(error) : resolve())
  })
}

