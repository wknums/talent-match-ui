import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'

const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash'
const common = resolve('infra/scripts/lib/common.sh')
const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true })
})

async function archive(metadata: string, entry = 'wwwroot/build-info.json') {
  const directory = mkdtempSync(join(tmpdir(), 'talentmatch-metadata-'))
  directories.push(directory)
  const path = join(directory, "app's artifact.zip")
  const zip = new JSZip()
  zip.file(entry, metadata)
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
  return path
}

function readMetadata(path: string, property = 'administrationContract', hide = '') {
  return spawnSync(bash, ['-c', `
    source "$1"
    hidden_tools="$5"
    command() {
      if [[ "\${1:-}" == -v ]]; then
        case " $hidden_tools " in *" $2 "*) return 1 ;; esac
      fi
      builtin command "$@"
    }
    read_artifact_metadata "$2" "$3" "$4"
  `, 'artifact-metadata-test', common, path, 'wwwroot/build-info.json', property, hide], {
    encoding: 'utf8',
    timeout: 20_000,
  })
}

describe('deployment artifact metadata', () => {
  it('reads compressed metadata from a ZIP path containing spaces and apostrophes', async () => {
    const path = await archive('{"administrationContract":"shared-authority-v1","authMode":"entra"}')
    const result = readMetadata(path)
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('shared-authority-v1')
    expect(readMetadata(path, 'authMode').stdout).toBe('entra')
  })

  it.runIf(process.platform === 'win32')('reads metadata with PowerShell when unzip is unavailable', async () => {
    const path = await archive('{"administrationContract":"shared-authority-v1"}')
    const result = readMetadata(path, 'administrationContract', 'unzip')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('shared-authority-v1')
  })

  it('reports a missing ZIP entry without attempting to parse empty JSON', async () => {
    const result = readMetadata(await archive('{}', 'different.json'))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Unable to read 'wwwroot/build-info.json'")
    expect(result.stderr).not.toContain('Unexpected end of JSON input')
  })

  it('rejects malformed JSON without echoing metadata contents', async () => {
    const result = readMetadata(await archive('{"private-marker":'))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Artifact build metadata is not valid JSON.')
    expect(result.stderr).not.toContain('private-marker')
  })

  it('reports the required tool when no supported ZIP reader is available', async () => {
    const result = readMetadata(await archive('{}'), 'administrationContract', 'unzip powershell.exe')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('requires unzip or Windows PowerShell')
    expect(result.stderr).not.toContain('Unexpected end of JSON input')
  })
})
