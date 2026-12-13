import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const repoRoot = new URL('../', import.meta.url)
const { version } = JSON.parse(readFileSync(new URL('package.json', repoRoot), 'utf8')) as { version: string }

function readCommit() {
  const shaPattern = /^[0-9a-f]{7,64}$/i
  const envCommit = [process.env.PAKTI_BUILD_COMMIT, process.env.VERCEL_GIT_COMMIT_SHA]
    .map((value) => value?.trim())
    .find((value) => value && shaPattern.test(value))

  if (envCommit) return envCommit.toLowerCase()

  const git = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 2000,
    windowsHide: true,
  })
  const gitCommit = git.stdout?.trim()
  return git.status === 0 && gitCommit && shaPattern.test(gitCommit) ? gitCommit : null
}

export function defineBuildInfo() {
  return {
    __BUILD_INFO__: JSON.stringify({ version, buildTime: new Date().toISOString(), commit: readCommit() }),
  }
}
