declare const __BUILD_INFO__: {
  version: string
  buildTime: string
  commit: string | null
}

export function getBuildInfo() {
  const { version, buildTime, commit } = __BUILD_INFO__
  const timeId = buildTime.slice(0, 19).replace(/[-:]/g, '').replace('T', '-') + 'Z'

  return {
    version,
    buildTime,
    label: `Build ${commit?.slice(0, 7) ?? timeId}`,
  }
}
