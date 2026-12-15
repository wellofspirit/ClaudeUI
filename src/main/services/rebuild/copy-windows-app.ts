import * as fs from 'node:fs'

/** Copy the packaged tree as it is on disk, including the opaque app.asar file. */
export async function copyWindowsApp(from: string, to: string): Promise<void> {
  // Electron's fs.cp walks app.asar as a directory and tries to open the
  // missing destination as an archive. Don't toggle process.noAsar across an await.
  const disk = process.versions.electron ? await import('node:original-fs') : fs
  await disk.promises.cp(from, to, {
    recursive: true,
    errorOnExist: true,
    force: false,
    verbatimSymlinks: true
  })
}
